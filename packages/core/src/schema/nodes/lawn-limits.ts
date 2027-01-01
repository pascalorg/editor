export const LAWN_LIMITS = {
  minPoints: 3,
  maxPoints: 200,
  maxCoordinate: 100000,
  minArea: 0.25,
  maxArea: 10000,
  minHeight: 0.01,
  maxHeight: 1000,
  minBladeWidth: 0.002,
  maxBladeWidth: 0.03,
  minDensity: 1,
  maxDensity: 100,
  maxEdgeFade: 4,
  maxFlowerDensity: 2,
  maxSpecies: 3,
  /** Shared by every saved stroke on one lawn, including single-point dabs. */
  maxStrokePoints: 20000,
  minStrokeRadius: 0.05,
  maxStrokeRadius: 1000,
  maxCandidates: 250000,
  maxBaseTriangles: 131072,
  maxFlowers: 1024,
} as const

export const LAWN_STROKE_BUDGET_MESSAGE =
  'A lawn has a shared budget of 20,000 brush points across all strokes. Remove older strokes or use fewer points.'

export function lawnStrokePointCount(strokes: readonly { points: readonly unknown[] }[]): number {
  return strokes.reduce((count, stroke) => count + stroke.points.length, 0)
}

/**
 * What the grass multiplies its picked colour by, per linear channel, before the light and dark of
 * its own texture: blades at their foot, blades ripe at the tip, and the ground that takes over
 * far off. Saved lawns were picked against this balance of red and green: a step towards neutral
 * turns a meadow such as Bag End's from green to mustard. Move the three rows together.
 */
export const LAWN_TINT = {
  blade: [0.83, 1.05, 1.22],
  ripe: [1.46, 1.27, 1.08],
  ground: [0.65, 0.82, 0.98],
} as const
