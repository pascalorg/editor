import { refuse } from '../agent-tools/refusal'
import type { TerrainBreakNode } from '../schema/nodes/terrain-break'
import { validateTerrainBreak } from './terrain-break-checks'
import { edgesOf } from './terrain-break-line'
import { terrainBreakHeightAt } from './terrain-break-planes'
import type { TerrainField } from './terrain-field'

export function terrainBreakFacts(boundary: TerrainBreakNode, field: TerrainField) {
  validateTerrainBreak(boundary)
  const exact = boundary.left !== 'ground' && boundary.right !== 'ground'
  const batterRad = ((boundary.batterDeg ?? 0) * Math.PI) / 180
  const slantFactor = batterRad > 0 ? 1 / Math.cos(batterRad) : 1
  let lengthM = 0
  let faceAreaM2 = 0
  let dropMinM = Number.POSITIVE_INFINITY
  let dropMaxM = Number.NEGATIVE_INFINITY
  const left = { minM: Number.POSITIVE_INFINITY, maxM: Number.NEGATIVE_INFINITY }
  const right = { minM: Number.POSITIVE_INFINITY, maxM: Number.NEGATIVE_INFINITY }
  let sampleCount = 0
  for (const [a, b] of edgesOf(boundary)) {
    const length = Math.hypot(b[0] - a[0], b[1] - a[1])
    lengthM += length
    const count = exact ? 1 : Math.max(1, Math.ceil(length / field.spacing))
    if (sampleCount + count + 1 > 20_000)
      refuse('sampling_limit', 'Terrain-break facts exceed 20,000 samples.')
    let previous = 0
    for (let i = 0; i <= count; i++) {
      const x = a[0] + (b[0] - a[0]) * (i / count)
      const z = a[1] + (b[1] - a[1]) * (i / count)
      const lh = terrainBreakHeightAt(field, boundary, 'left', x, z)
      const rh = terrainBreakHeightAt(field, boundary, 'right', x, z)
      if (!Number.isFinite(lh) || !Number.isFinite(rh))
        refuse('no_terrain', 'Terrain-break traces must be finite.')
      left.minM = Math.min(left.minM, lh)
      left.maxM = Math.max(left.maxM, lh)
      right.minM = Math.min(right.minM, rh)
      right.maxM = Math.max(right.maxM, rh)
      const drop = lh - rh
      dropMinM = Math.min(dropMinM, Math.abs(drop))
      dropMaxM = Math.max(dropMaxM, Math.abs(drop))
      if (i > 0) {
        const span = length / count
        if (previous * drop < 0) dropMinM = 0
        const vertArea =
          previous * drop < 0
            ? (span * (previous * previous + drop * drop)) /
              (2 * (Math.abs(previous) + Math.abs(drop)))
            : (span * (Math.abs(previous) + Math.abs(drop))) / 2
        faceAreaM2 += vertArea * slantFactor
      }
      previous = drop
      sampleCount++
    }
  }
  return {
    breakId: boundary.id,
    line: boundary.line,
    kind: boundary.kind,
    ...(boundary.batterDeg ? { batterDeg: boundary.batterDeg } : {}),
    lengthM,
    left,
    right,
    dropMinM,
    dropMaxM,
    faceAreaM2,
    ...(!exact
      ? {
          sampling: {
            approximate: true as const,
            method: 'side_isolated_trace_trapezoids',
            spacingM: field.spacing,
            sampleCount,
          },
        }
      : {}),
  }
}
