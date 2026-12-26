import type { StairNode } from '../../schema'

export function resolveStairArcDimensions(stair: StairNode, totalRise: number) {
  const spiral = stair.stairType === 'spiral'
  const stepCount = Math.max(2, Math.round(stair.stepCount ?? 10))
  const innerRadius = Math.max(0.2, stair.innerRadius ?? 0.9)
  const width = Math.max(stair.width ?? 1, 0.4)
  const outerRadius = innerRadius + width
  const walkingRadius = innerRadius + width / 2
  const sweepAngle = stair.sweepAngle ?? (spiral ? Math.PI * 2 : Math.PI / 2)
  const stepSweep = sweepAngle / stepCount
  const thickness = Math.max(stair.thickness ?? 0.25, 0.001)
  const riserHeight = totalRise / stepCount
  const landingSweep =
    spiral && stair.topLandingMode === 'integrated'
      ? Math.min(Math.PI * 2, Math.max(0.001, stair.topLandingDepth ?? 0.9) / walkingRadius) *
        Math.sign(sweepAngle || 1)
      : 0
  return {
    stepCount,
    innerRadius,
    outerRadius,
    width,
    walkingRadius,
    sweepAngle,
    stepSweep,
    thickness,
    riserHeight,
    going: Math.abs(stepSweep) * walkingRadius,
    landingSweep,
    nosingSweep: ((stair.construction?.nosing ?? 0) / walkingRadius) * Math.sign(sweepAngle || 1),
  }
}
